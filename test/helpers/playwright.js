// A stand-in for Playwright in a job's worktree, so that pnpm, the package script and the flag in a test are the real ones. It is the case
// the rerun rules are about: red in the whole run, green when only the red tests run (--last-failed).
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFiles } from "./git-repo.js";

/** What the repo has in git. The step is `pnpm e2e`. */
export const PLAY_FILES = {
  "package.json": JSON.stringify({ name: "x", private: true, scripts: { e2e: "playwright test" }, devDependencies: { "@playwright/test": "^1.66.0" } }),
  "playwright.config.ts": "export default { retries: 0 };\n",
  ".gitignore": "node_modules\nplayed.txt\ngreen\nnolist\ncrash\nmove\nran.txt\n",
};
export const PLAY_ONLY = "pnpm e2e --last-failed --trace retain-on-failure";
/** What the stand-in gets in a second run: of only the red tests, and of the whole step. */
export const ONLY_ARGS = "test --last-failed --trace retain-on-failure", AGAIN_ARGS = "test --trace retain-on-failure";

/** With a file `green` every run is green. With `nolist` the first run leaves no list, and the second whole run is green. With `crash` the
 *  first run fails outside its tests, as Playwright 1.66 does when its web server does not start: the list is empty, and it finds no test then. */
const SCRIPT = `#!/bin/sh
echo "$*" >> "$PWD/played.txt"
[ -e crash ] && case " $* " in *" --last-failed "*) echo "Error: No tests found"; exit 1 ;; esac
[ -e green ] && exit 0
if [ -e crash ]; then touch green; echo '{"status":"failed","failedTests":[]}' > "\${PLAYWRIGHT_LAST_RUN_OUTPUT_FILE:-/dev/null}"; exit 1; fi
case " $* " in *" --last-failed "*) exit 0 ;; esac
if [ -e nolist ]; then touch green; else echo '{"status":"failed","failedTests":["b"]}' > "\${PLAYWRIGHT_LAST_RUN_OUTPUT_FILE:-/dev/null}"; fi
exit 1
`;

/** @param {string} worktree @param {...string} flags files the stand-in looks at */
export function installPlaywright(worktree, ...flags) {
  writeFiles(worktree, { "node_modules/.bin/playwright": SCRIPT });
  chmodSync(join(worktree, "node_modules/.bin/playwright"), 0o755);
  for (const flag of flags) writeFileSync(join(worktree, flag), "");
}

/** The arguments of each run since the last call. @param {string} worktree */
export function played(worktree) {
  const path = join(worktree, "played.txt");
  const runs = readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
  writeFileSync(path, "");
  return runs;
}
