// A small UI project whose Playwright is a stand-in with real rules for what a check hands it: --test-list, --test-list-invert, --last-failed,
// the list of red tests and the lines of the kit's recorder. So a test sees which UI tests a check really ran.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFiles } from "./git-repo.js";

/** A spec file: per test its title and the files below ui/src it uses. @param {Record<string, string[]>} tests */
export const specFile = (tests) => Object.entries(tests).map(([title, uses]) => `// test: ${title} | ${uses.join(" ")}\n`).join("");

/** A spec file whose tests a function of another file declares. @param {string} file */
export const callsFile = (file) => `import { shared } from "./${file.replace(/\.ts$/, "")}";\n// calls: ${file}\n`;

/** What the repo has in git: three specs, app.ts is used by all of them. */
export const UI_FILES = {
  "ui/package.json": JSON.stringify({ name: "ui", private: true, scripts: { e2e: "playwright test" }, devDependencies: { "@playwright/test": "^1.66.0" } }),
  "ui/playwright.config.ts": 'export default { testDir: "e2e" };\n',
  "ui/e2e/a.spec.ts": specFile({ a1: ["app.ts", "a.ts"], a2: ["app.ts", "a.ts"] }),
  "ui/e2e/b.spec.ts": specFile({ b1: ["app.ts", "b.ts"] }),
  "ui/e2e/c.spec.ts": specFile({ c1: ["app.ts", "c.ts"], c2: ["app.ts", "c.ts"] }),
  "ui/src/app.ts": "app\n", "ui/src/a.ts": "a\n", "ui/src/b.ts": "b\n", "ui/src/c.ts": "c\n", "ui/src/unused.ts": "u\n",
  ".gitignore": "node_modules\nstate/\ntest-results\n",
};
export const E2E = "pnpm --dir ui e2e";

/** ui/state/red: the titles that are red; flaky: red in the first run only; mode: norecorder, nothing (a list finds no test), crash (red outside
 *  its tests), nolist (red without a list), nonumber (does not say how many tests run), kill (ends by a signal after its list), hang. */
export const PLAYWRIGHT = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), at = (f) => { try { return fs.readFileSync("state/" + f, "utf8").trim().split("\\n").filter(Boolean); } catch { return []; } };
const after = (name) => { const i = args.indexOf(name); return i < 0 ? null : fs.readFileSync(args[i + 1], "utf8").split("\\n").map((l) => l.trim()).filter(Boolean); };
const list = after("--test-list"), out = after("--test-list-invert"), last = process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE, mode = at("mode");
const flaky = at("flaky");
const inFile = (f) => [...fs.readFileSync("e2e/" + f, "utf8").matchAll(/^\\/\\/ test: (.*?) \\| ?(.*)$/gm)].map((m) => ({ at: f, title: m[1], uses: m[2].split(" ").filter(Boolean) }));
// A project with a test folder of its own beside the one the lists go by.
const smoke = fs.existsSync("smoke") ? fs.readdirSync("smoke").map((f) => "../smoke/" + f) : [];
let tests = [...fs.readdirSync("e2e"), ...smoke].filter((f) => f.endsWith(".spec.ts")).sort().flatMap((f) =>
  [...inFile(f), ...[...fs.readFileSync("e2e/" + f, "utf8").matchAll(/^\\/\\/ calls: (.*)$/gm)].flatMap((m) => inFile(m[1]))].map((t) => ({ ...t, id: f + ":" + t.title, file: f })));
if (list) tests = tests.filter((t) => list.includes(t.file) && list.includes(t.at) && !mode.includes("nothing"));
if (out) tests = tests.filter((t) => !out.includes("[] › " + t.at + " › " + t.title));
if (args.includes("--last-failed")) { const { failedTests } = JSON.parse(fs.readFileSync(last, "utf8")); tests = tests.filter((t) => failedTests.includes(t.id)); }
fs.appendFileSync("state/ran", JSON.stringify({ args: args.filter((a) => !a.startsWith("/")), tests: tests.map((t) => t.title) }) + "\\n");
if (!mode.includes("nonumber")) console.log("Running " + tests.length + " test" + (tests.length === 1 ? "" : "s") + " using 1 worker");
if (mode.includes("hang")) { setTimeout(() => {}, 600000); return; }
if (!mode.includes("norecorder") && process.env.FACTORY_TEST_MAP) for (const t of tests)
  fs.appendFileSync(process.env.FACTORY_TEST_MAP, JSON.stringify({ id: t.id, project: "", spec: path.posix.join("ui/e2e", t.file), root: "ui/e2e", dirs: smoke.length ? ["ui/e2e", "ui/smoke"] : ["ui/e2e"], ...(t.at === t.file ? {} : { at: "ui/e2e/" + t.at }), title: [t.title], files: t.uses.map((u) => "ui/src/" + u) }) + "\\n");
const red = mode.includes("crash") ? [] : tests.filter((t) => at("red").includes(t.title) || flaky.includes(t.title)).map((t) => t.id);
fs.rmSync("state/flaky", { force: true });
if (last && !mode.includes("nolist")) fs.writeFileSync(last, JSON.stringify({ status: red.length ? "failed" : "passed", failedTests: red }));
if (mode.includes("kill")) process.kill(process.ppid, "SIGKILL"), process.kill(process.pid, "SIGKILL");
process.exit(red.length || mode.includes("crash") ? 1 : 0);
`;

/** Puts the stand-in into a worktree. @param {string} worktree */
export function installUi(worktree) {
  if (existsSync(join(worktree, "ui/state"))) return;
  writeFiles(worktree, { "ui/node_modules/.bin/playwright": PLAYWRIGHT, "ui/state/ran": "" });
  chmodSync(join(worktree, "ui/node_modules/.bin/playwright"), 0o755);
}

/** Sets what the stand-in goes by; no words: takes it back. @param {string} worktree @param {"red"|"flaky"|"mode"} what @param {...string} words */
export function setUi(worktree, what, ...words) {
  if (words.length) writeFileSync(join(worktree, "ui/state", what), words.join("\n"));
  else rmSync(join(worktree, "ui/state", what), { force: true });
}

/** The runs since the last call: the options and the titles of the tests. @param {string} worktree @returns {{args: string[], tests: string[]}[]} */
export function uiRan(worktree) {
  const file = join(worktree, "ui/state/ran"), runs = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  writeFileSync(file, "");
  return runs;
}
